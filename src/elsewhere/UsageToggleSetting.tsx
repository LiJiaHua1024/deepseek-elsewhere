import { setShowUsageInChat, useElsewherePrefs } from './preferences.js'
import { useText } from './text.js'
import { SettingsSwitch } from './SettingsSwitch.js'
import styles from './UsageToggleSetting.module.css'

/** Web/桌面端通用设置页里的「对话内显示轻量用量」开关项。 */
export const UsageToggleSetting = () => {
  const tx = useText()
  const checked = useElsewherePrefs((state) => state.showUsageInChat)
  const label = tx('对话内显示轻量用量', 'Show compact usage in chat')
  const description = tx(
    '在输入栏右侧显示上下文占用圆环，并在触发摘要时显示提示',
    'Show context ring in composer and summary divider in chat'
  )

  return (
    <div className={styles.cell}>
      <div className={styles.text}>
        <div className={styles.label}>{label}</div>
        <div className={styles.description}>{description}</div>
      </div>
      <SettingsSwitch
        label={label}
        checked={checked}
        onToggle={() => setShowUsageInChat(!checked)}
      />
    </div>
  )
}
