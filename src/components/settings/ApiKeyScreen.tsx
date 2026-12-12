import { useState } from 'react'
import whale from '../../assets/elsewhere-whale.svg'
import { ModelServicesDialog } from '../../elsewhere/models/ModelSettingsViews.js'
import { CloudSyncRestoreDialog } from '../../elsewhere/sync/CloudSyncViews.js'
import { useText } from '../../elsewhere/text.js'
import { useTranslate } from '../../i18n/index.js'
import advancedStyles from './AdvancedApiSettings.module.css'
import { useApiKeyForm } from './useApiKeyForm.js'
import styles from './ApiKeyScreen.module.css'

export const ApiKeyScreen = () => {
  const t = useTranslate()
  const tx = useText()
  const form = useApiKeyForm()
  const [advanced, setAdvanced] = useState(false)
  const [restoreOpen, setRestoreOpen] = useState(false)

  return (
    <main className={styles.page}>
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault()
          void form.submit()
        }}
      >
        <img className={styles.whale} src={whale} alt="" />
        <h1>{t('apiKeyStart')}</h1>
        <input
          aria-label={t('apiKeyPlaceholder')}
          aria-invalid={Boolean(form.error)}
          type="password"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="go"
          placeholder={t('apiKeyPlaceholder')}
          value={form.value}
          onChange={(event) => form.setValue(event.target.value)}
        />
        {form.error ? (
          <div role="alert" className={styles.error}>
            {form.error}
          </div>
        ) : null}
        <button type="submit" disabled={form.verifying || !form.value.trim()}>
          {t(form.verifying ? 'apiKeyVerifying' : 'confirm')}
        </button>
        <a href="https://platform.deepseek.com/api_keys">{t('apiKeyGet')}</a>
        <button className={advancedStyles.entry} type="button" onClick={() => setAdvanced(true)}>
          {tx('配置其他模型服务', 'Configure other model services')}
        </button>
        <button className={advancedStyles.entry} type="button" onClick={() => setRestoreOpen(true)}>
          {tx('从云同步恢复', 'Restore from cloud sync')}
        </button>
      </form>
      {advanced ? <ModelServicesDialog onClose={() => setAdvanced(false)} /> : null}
      {restoreOpen ? <CloudSyncRestoreDialog onClose={() => setRestoreOpen(false)} /> : null}
    </main>
  )
}
