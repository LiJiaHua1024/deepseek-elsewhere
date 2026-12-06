import { Converter } from 'opencc-js'
import { android } from '../app/android.js'
import { useSettings, type Locale } from '../services/settings.js'

export const TOP_UP_URL = 'https://platform.deepseek.com/top_up'

export const externalLinkProps = () =>
  android
    ? { href: TOP_UP_URL }
    : { href: TOP_UP_URL, target: '_blank', rel: 'noopener noreferrer' }

export const isZhLocale = (locale: Locale): boolean =>
  locale === 'zh-CN' || locale === 'zh-Hant' || locale === 'zh-HK'

export const useIsZh = (): boolean => useSettings((state) => isZhLocale(state.locale))

const converters = new Map<Locale, (text: string) => string>()
const converted = new Map<string, string>()

const toTraditional = (text: string, locale: Locale): string => {
  if (!text) {
    return text
  }
  const key = `${locale}\u0000${text}`
  const cached = converted.get(key)
  if (cached !== undefined) {
    return cached
  }
  const converter = converters.get(locale) ?? Converter({
    from: 'cn',
    to: locale === 'zh-HK' ? 'hk' : 'twp',
  })
  converters.set(locale, converter)
  const result = converter(text)
  converted.set(key, result)
  return result
}

/** 硬编码的中英文二选一：简中返回原文，繁中转换，其他语言返回英文。 */
export const zt = (zhText: string, enText: string): string => {
  const { locale } = useSettings.getState()
  if (locale === 'zh-CN') {
    return zhText
  }
  if (locale === 'zh-Hant' || locale === 'zh-HK') {
    return toTraditional(zhText, locale)
  }
  return enText
}

export const pickText = <T,>(locale: Locale, zhText: T, enText: T): T => {
  if (!isZhLocale(locale)) {
    return enText
  }
  if (locale === 'zh-CN' || typeof zhText !== 'string') {
    return zhText
  }
  return toTraditional(zhText, locale) as T
}

export const formatUpdatedTime = (timestampMs: number, locale: Locale): string => {
  const diffMs = Date.now() - timestampMs
  if (diffMs < 60_000) {
    return pickText(locale, '刚刚更新', 'Just now')
  }
  const date = new Date(timestampMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return pickText(locale, `更新于 ${hh}:${mm}`, `Updated ${hh}:${mm}`)
}
