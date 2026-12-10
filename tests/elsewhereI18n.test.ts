import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import zhHantMessages from '../src/elsewhere/i18n/zhHant.json' with { type: 'json' }
import zhHkMessages from '../src/elsewhere/i18n/zhHk.json' with { type: 'json' }
import {
  formatText,
  formatUpdatedTime,
  getTextPicker,
  isZhLocale,
  pickText,
} from '../src/elsewhere/text.js'
import { getClientToolsAreaTitle } from '../src/elsewhere/tools/timelineTitle.js'
import {
  CURATED_EDGE_VOICES,
  localizeEdgeVoice,
} from '../src/elsewhere/voice/edgeVoices.js'
import {
  DEFAULT_EDGE_VOICE_ID,
  getAsrSummaryLabel,
  useVoiceConfig,
} from '../src/elsewhere/voice/config.js'
import { getSamplePreviewText } from '../src/elsewhere/voice/tts.js'
import type { Locale } from '../src/i18n/locale.js'
import { describeReply } from '../src/services/chat/describe.js'
import type { AssistantMessage } from '../src/services/chat/types.js'
import type { ReplyView } from '../src/services/chat/view.js'
import { useSettings } from '../src/services/settings.js'

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SRC_DIR = join(ROOT_DIR, 'src')
const HAS_CJK = /[\u4e00-\u9fff]/
const BANNED_UI_FORMS = ['設置', '啓', '後臺', '回復', '全域性']

const collectSourceFiles = (): string[] => {
  const targets = [
    join(SRC_DIR, 'elsewhere'),
    join(SRC_DIR, 'components'),
    join(SRC_DIR, 'services', 'chat', 'describe.ts'),
    join(SRC_DIR, 'services', 'chat', 'store.ts'),
  ]
  const files: string[] = []
  const walk = (entry: string) => {
    if (!existsSync(entry)) {
      return
    }
    const stat = statSync(entry)
    if (stat.isFile()) {
      if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
        files.push(entry)
      }
      return
    }
    for (const name of readdirSync(entry)) {
      walk(join(entry, name))
    }
  }
  for (const target of targets) {
    walk(target)
  }
  return files
}

const readJsString = (src: string, start: number): { value: string; end: number } | null => {
  const quote = src[start]
  if (quote !== "'" && quote !== '"') {
    return null
  }
  let value = ''
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\\' && i + 1 < src.length) {
      const next = src[i + 1]
      value +=
        next === 'n'
          ? '\n'
          : next === 't'
            ? '\t'
            : next === 'r'
              ? '\r'
              : next === "'" || next === '"' || next === '\\'
                ? next
                : `\\${next}`
      i += 1
      continue
    }
    if (ch === quote) {
      return { value, end: i + 1 }
    }
    value += ch
  }
  return null
}

const extractLiteralZhCalls = (source: string): string[] => {
  const results: string[] = []
  const callRe = /\b(tx|tr|pickText|formatText)\s*\(/g
  for (const match of source.matchAll(callRe)) {
    const fn = match[1]
    const openIdx = source.indexOf('(', match.index)
    let depth = 1
    let argIndex = 0
    let argStart = openIdx + 1
    let quote: string | null = null
    for (let i = openIdx + 1; i < source.length && depth > 0; i++) {
      const ch = source[i]
      if (quote) {
        if (ch === '\\' && i + 1 < source.length) {
          i += 1
          continue
        }
        if (ch === quote) {
          quote = null
        }
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch
      } else if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1
        if (depth === 0) {
          const targetIdx = fn === 'tx' || fn === 'tr' ? 0 : 1
          if (argIndex === targetIdx) {
            const raw = source.slice(argStart, i).trim()
            const parsed = readJsString(raw, 0)
            if (parsed && parsed.end === raw.length && HAS_CJK.test(parsed.value)) {
              results.push(parsed.value)
            }
          }
          break
        }
      } else if (ch === ',' && depth === 1) {
        const targetIdx = fn === 'tx' || fn === 'tr' ? 0 : 1
        if (argIndex === targetIdx) {
          const raw = source.slice(argStart, i).trim()
          const parsed = readJsString(raw, 0)
          if (parsed && parsed.end === raw.length && HAS_CJK.test(parsed.value)) {
            results.push(parsed.value)
          }
        }
        argIndex += 1
        argStart = i + 1
      }
    }
  }
  return results
}

describe('Elsewhere Traditional Chinese localization', () => {
  it('covers all literal Chinese UI calls in zhHant.json and avoids non-standard OpenCC forms', () => {
    const missing: Array<{ file: string; key: string }> = []
    for (const file of collectSourceFiles()) {
      const source = readFileSync(file, 'utf8')
      for (const key of extractLiteralZhCalls(source)) {
        if (!Object.hasOwn(zhHantMessages, key)) {
          missing.push({ file: file.replace(ROOT_DIR, ''), key })
        }
      }
    }
    assert.deepEqual(missing, [])

    const badForms: Array<{ dict: string; key: string; value: string; form: string }> = []
    for (const [dictName, dict] of [
      ['zhHant', zhHantMessages],
      ['zhHk', zhHkMessages],
    ] as const) {
      for (const [key, value] of Object.entries(dict)) {
        for (const form of BANNED_UI_FORMS) {
          if (value.includes(form)) {
            badForms.push({ dict: dictName, key, value, form })
          }
        }
      }
    }
    assert.deepEqual(badForms, [])
  })

  it('returns distinct stable TextPicker references across zh-CN, zh-Hant, zh-HK, and en-US', () => {
    const locales: Locale[] = ['zh-CN', 'zh-Hant', 'zh-HK', 'en-US']
    const pickers = locales.map((locale) => getTextPicker(locale))
    for (let i = 0; i < pickers.length; i++) {
      assert.equal(pickers[i], getTextPicker(locales[i]))
      for (let j = i + 1; j < pickers.length; j++) {
        assert.notEqual(pickers[i], pickers[j])
      }
    }
    assert.equal(isZhLocale('zh-CN'), true)
    assert.equal(isZhLocale('zh-Hant'), true)
    assert.equal(isZhLocale('zh-HK'), true)
    assert.equal(isZhLocale('en-US'), false)
    assert.equal(pickText('zh-Hant', '模型服务', 'Model services'), '模型服務')
    assert.equal(pickText('zh-HK', '保存', 'Save'), '保存')
    assert.equal(pickText('zh-Hant', '保存', 'Save'), '儲存')
  })

  it('preserves dynamic interpolated values verbatim without Traditional conversion', () => {
    const rendered = formatText(
      'zh-Hant',
      '正在调用 {label} · 第 {step} 步',
      'Running {label} · Step {step}',
      { label: '简体工具名', step: 2 }
    )
    assert.equal(rendered, '正在呼叫 简体工具名 · 第 2 步')
  })

  it('localizes describeReply thinking-only notices and marks them non-copyable', () => {
    const prevLocale = useSettings.getState().locale
    const baseReply: AssistantMessage = {
      id: 'a1',
      role: 'assistant',
      status: 'done',
      stopReason: 'max_tokens',
      blocks: [{ type: 'thinking', thinking: 'internal thoughts', elapsedSeconds: 3 }],
    }
    try {
      useSettings.setState({ locale: 'zh-CN' })
      const cn = describeReply(baseReply, (key) => key)
      assert.equal(cn?.copyable, false)
      assert.ok(cn?.text.includes('输出上限'))

      useSettings.setState({ locale: 'zh-Hant' })
      const hant = describeReply(baseReply, (key) => key)
      assert.equal(hant?.copyable, false)
      assert.ok(hant?.text.includes('輸出上限'))
      assert.ok(!hant?.text.includes('阶段'))

      useSettings.setState({ locale: 'zh-HK' })
      const hk = describeReply(baseReply, (key) => key)
      assert.equal(hk?.copyable, false)
      assert.ok(hk?.text.includes('輸出上限'))

      useSettings.setState({ locale: 'en-US' })
      const en = describeReply(baseReply, (key) => key)
      assert.equal(en?.copyable, false)
      assert.ok(en?.text.includes('output limit'))
    } finally {
      useSettings.setState({ locale: prevLocale })
    }
  })

  it('localizes Edge voices, ASR summary, client tools title, preview text, and timestamps consistently', () => {
    const rawVoice = CURATED_EDGE_VOICES.find((voice) => voice.id === DEFAULT_EDGE_VOICE_ID)!
    const hantVoice = localizeEdgeVoice(rawVoice, 'zh-Hant')
    assert.equal(hantVoice.name, '曉曉')
    assert.ok(!hantVoice.meta.includes('女声'))
    assert.ok(!hantVoice.meta.includes('话'))

    const hkVoice = localizeEdgeVoice(rawVoice, 'zh-HK')
    assert.equal(hkVoice.name, '曉曉')
    assert.ok(!hkVoice.meta.includes('话'))

    const systemAsrConfig = { ...useVoiceConfig.getState().config, asrProvider: 'system' as const }
    const hantAsr = getAsrSummaryLabel(systemAsrConfig, 'zh-Hant')
    const hkAsr = getAsrSummaryLabel(systemAsrConfig, 'zh-HK')
    assert.ok(!hantAsr.includes('识'))
    assert.ok(!hkAsr.includes('识'))
    assert.equal(hantAsr, pickText('zh-Hant', '系统识别', 'System'))
    assert.equal(hkAsr, pickText('zh-HK', '系统识别', 'System'))

    assert.ok(getSamplePreviewText('zh-Hant').includes('這是 Elsewhere 的語音朗讀試聽效果'))
    assert.ok(getSamplePreviewText('zh-HK').includes('這是 Elsewhere 的語音朗讀試聽效果'))

    const toolView = {
      steps: [
        {
          type: 'client_tool',
          stepNumber: 1,
          block: {
            type: 'client_tool_call',
            id: 't1',
            name: 'web_search',
            input: {},
            status: 'running',
            startedAt: 1000,
          },
        },
      ],
      searchResults: [],
    } as unknown as ReplyView
    assert.equal(
      getClientToolsAreaTitle(toolView, true, 2000, false, 'zh-Hant'),
      '正在搜尋網頁 · 第 1 步'
    )
    assert.equal(
      getClientToolsAreaTitle(toolView, true, 2000, false, 'zh-HK'),
      '正在搜索網頁 · 第 1 步'
    )
    assert.equal(formatUpdatedTime(Date.now(), 'zh-Hant'), '剛剛更新')
    assert.equal(formatUpdatedTime(Date.now() - 120_000, 'zh-Hant').startsWith('更新於 '), true)
  })

  it('does not add opencc-js as a runtime dependency in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    assert.equal(pkg.dependencies?.['opencc-js'], undefined)
    assert.equal(pkg.devDependencies?.['opencc-js'], undefined)
  })
})
