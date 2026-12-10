import { getRegionName, provinces, type UserLocation } from '../location.js'
import type { Locale } from '../settings.js'
import { localeLabels } from '../../i18n/localeLabels.js'
import { formatDate } from '../../utils/format.js'

/**
 * latest_reminder 只接受 DeepSeek 文档列出的语言名，且必须用该语言自身书写。
 * 应用 locale 里带有地区或书写变体，需要收敛到接口认识的名字。
 */
const REMINDER_LANGUAGE: Partial<Record<Locale, string>> = {
  'zh-CN': '中文',
  'zh-Hant': '中文繁體',
  'zh-HK': '中文香港',
  'fr-CA': 'français',
  'pt-BR': 'português',
  'pt-PT': 'português',
  'es-419': 'español',
  'es-US': 'español',
  az: 'Azərbaycanca',
  kk: 'қазақтілі',
  vi: 'TiếngViệt',
  nb: 'English',
}

/** 缺少官方对应语言的 locale 回退到英文，星期和地名同步按该语言格式化。 */
const REMINDER_LOCALE_FALLBACK: Partial<Record<Locale, Locale>> = {
  nb: 'en-US',
}

const locationName = (location: UserLocation | null, locale: Locale): string => {
  if (!location) {
    return ''
  }
  if (location.region === 'CN' && locale === 'zh-CN') {
    const province = provinces.find((item) => item.code === location.province)
    const city = province?.cities.find((item) => item.code === location.city)
    return city?.name ?? province?.name ?? getRegionName('CN', locale)
  }
  return getRegionName(location.region, locale)
}

/** 模型约定的五项信息；日期与星期使用浏览器本地时区，避免 UTC 日期跨日。 */
export const createLatestReminder = (
  { locale, location }: { locale: Locale; location: UserLocation | null },
  now = new Date()
): string => {
  const formatLocale = REMINDER_LOCALE_FALLBACK[locale] ?? locale
  return [
    formatDate(now),
    new Intl.DateTimeFormat(formatLocale, { weekday: 'long' }).format(now),
    locationName(location, formatLocale),
    'Web',
    REMINDER_LANGUAGE[locale] ?? localeLabels[locale],
  ].join(',')
}
