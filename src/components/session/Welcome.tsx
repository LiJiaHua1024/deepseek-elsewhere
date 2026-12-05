import { useEffect, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { android } from '../../app/android.js'
import whale from '../../assets/elsewhere-whale.svg'
import {
  useAndroidColdStartGreeting,
  useAndroidWelcomeMessages,
  useTranslate,
} from '../../i18n/index.js'
import { DesktopModelTrigger } from '../../elsewhere/models/HeaderModelTrigger.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './Welcome.module.css'

let coldStartGreetingPending = true

/** 新对话：问候语 + 输入框。桌面端居中；移动端输入框吸底 */
export const Welcome = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const coldStartGreeting = useAndroidColdStartGreeting()
  const androidMessages = useAndroidWelcomeMessages()
  const [hasPhotoSuggestions, setHasPhotoSuggestions] = useState(false)
  const [coldStart] = useState(coldStartGreetingPending)
  const [greetingSample] = useState(Math.random)
  const androidGreeting = coldStart
    ? coldStartGreeting
    : androidMessages?.[Math.floor(greetingSample * androidMessages.length)]
  const greeting = (android && androidGreeting) || t('welcomeMessageChat250808')
  useEffect(() => {
    if (android) {
      coldStartGreetingPending = false
    }
  }, [])
  return (
    <div className={styles.container} data-drawer-free-pan={android ? '' : undefined}>
      {isMobile ? (
        <MobileHeader />
      ) : (
        <div className={styles.desktopHeader}>
          <span aria-hidden="true" />
          <DesktopModelTrigger />
          <span className={styles.desktopHeaderSpacer} aria-hidden="true" />
        </div>
      )}
      <div
        className={styles.welcome}
        data-side-shift={android ? 'center' : undefined}
        data-has-photo-suggestions={hasPhotoSuggestions ? 'true' : undefined}
      >
        <div className={styles.greeting}>
          {android ? <img src={whale} alt="" /> : null}
          {android ? <span className={styles.greetingText}>{greeting}</span> : greeting}
        </div>
        <ChatInput sessionId={null} onPhotoSuggestionsChange={setHasPhotoSuggestions} />
        {isMobile && !android ? <div className={styles.caveat}>{t('contentCaveat')}</div> : null}
      </div>
    </div>
  )
}
