import { android } from '../app/android.js'
import { useSettings, type Locale } from '../services/settings.js'
import zhHantMessages from './i18n/zhHant.json' with { type: 'json' }
import zhHkMessages from './i18n/zhHk.json' with { type: 'json' }

export const TOP_UP_URL = 'https://platform.deepseek.com/top_up'

export const externalLinkProps = () =>
  android
    ? { href: TOP_UP_URL }
    : { href: TOP_UP_URL, target: '_blank', rel: 'noopener noreferrer' }

export type TextParams = Record<string, string | number>
export type TextPicker = (zhText: string, enText: string, params?: TextParams) => string

const zhHant: Record<string, string> = zhHantMessages
const zhHk: Record<string, string> = zhHkMessages

export const isZhLocale = (locale: Locale): boolean =>
  locale === 'zh-CN' || locale === 'zh-Hant' || locale === 'zh-HK'

export const resolveLocale = (localeOrZh: Locale | boolean): Locale =>
  typeof localeOrZh === 'boolean' ? (localeOrZh ? 'zh-CN' : 'en-US') : localeOrZh

export const localizeZh = (zhText: string, locale: Locale): string => {
  if (!zhText || locale === 'zh-CN') {
    return zhText
  }
  if (locale === 'zh-HK') {
    return zhHk[zhText] ?? zhHant[zhText] ?? zhText
  }
  if (locale === 'zh-Hant') {
    return zhHant[zhText] ?? zhText
  }
  return zhText
}

export const pickText = <T,>(locale: Locale, zhText: T, enText: T): T => {
  if (!isZhLocale(locale)) {
    return enText
  }
  if (locale === 'zh-CN' || typeof zhText !== 'string') {
    return zhText
  }
  return localizeZh(zhText, locale) as T
}

const interpolate = (template: string, params?: TextParams): string => {
  if (!params) {
    return template
  }
  return template.replace(/\{(\w+)\}/g, (placeholder, key: string) =>
    Object.hasOwn(params, key) ? String(params[key]) : placeholder
  )
}

export const formatText = (
  locale: Locale,
  zhText: string,
  enText: string,
  params?: TextParams
): string => interpolate(pickText(locale, zhText, enText), params)

const pickers = new Map<Locale, TextPicker>()

export const getTextPicker = (locale: Locale): TextPicker => {
  let picker = pickers.get(locale)
  if (!picker) {
    picker = (zhText, enText, params) => formatText(locale, zhText, enText, params)
    pickers.set(locale, picker)
  }
  return picker
}

export const useElsewhereLocale = (): Locale => useSettings((state) => state.locale)

/** 按当前 locale 返回稳定 picker，在简中、繁中、港繁和英文之间切换时触发精确重渲染。 */
export const useText = (): TextPicker => useSettings((state) => getTextPicker(state.locale))

export const useIsZh = (): boolean => useSettings((state) => isZhLocale(state.locale))

export const formatUpdatedTime = (timestampMs: number, locale: Locale): string => {
  const diffMs = Date.now() - timestampMs
  if (diffMs < 60_000) {
    return formatText(locale, '刚刚更新', 'Just now')
  }
  const date = new Date(timestampMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return formatText(locale, '更新于 {time}', 'Updated {time}', { time: `${hh}:${mm}` })
}
